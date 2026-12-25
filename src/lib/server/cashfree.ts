/**
 * Cashfree Payments & Refunds integration.
 *
 * Uses the Cashfree Payments API v2023-08-01 directly via HTTP.
 * All requests are server-side only.
 *
 * Documentation (checked 2026-12; the code pins x-api-version 2023-08-01 on purpose:
 * webhook payloads are versioned per endpoint, so bumping the header is a deliberate
 * dashboard + code change, not a drive-by):
 *   - Create Order:  https://www.cashfree.com/docs/api-reference/payments/latest/orders/create
 *       (order_id unique -> 409 order_already_exists; returns payment_session_id)
 *   - Terminate:     https://www.cashfree.com/docs/api-reference/payments/latest/orders/terminate
 *   - Get Order:     https://www.cashfree.com/docs/api-reference/payments/latest/orders/get
 *       (order_status ACTIVE|PAID|EXPIRED|TERMINATION_REQUESTED|TERMINATED; returns payment_session_id)
 *   - Get Payments:  https://www.cashfree.com/docs/api-reference/payments/latest/payments/get-payments-for-order
 *   - Order Pay:     https://www.cashfree.com/docs/api-reference/payments/latest/payments/order-pay
 *   - Refunds:       https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create
 *   - Webhook signature: https://www.cashfree.com/docs/payments/online/webhooks/signature-verification
 *   - JS SDK (browser): https://www.cashfree.com/docs/payments/online/web/redirect
 */
import "server-only";
import {
  cashfreeHttp,
  normalisePaymentList,
  resolveCashfreeConfig,
  sanitiseQrImage,
  sanitiseUpiIntentLinks,
  uuidFromKey,
  verifyWebhookSignature,
  type CashfreeConfig,
  type GatewayOrderSnapshot,
} from "@/lib/server/payments-core";

/** A Cashfree API answer that was not 2xx. `status` 409 + code order_already_exists means the gateway order exists. */
export class CashfreeApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "CashfreeApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * The only reader of Cashfree env vars (see resolveCashfreeConfig for the
 * canonical names and legacy fallbacks).
 */
export function getCashfreeConfig(): CashfreeConfig {
  return resolveCashfreeConfig(process.env);
}

// ─── Types ─────────────────────────────────────────────────────────────────────

export type CashfreeOrderStatus =
  | "ACTIVE"
  | "PAID"
  | "EXPIRED";

export type CashfreeCreateOrderResult = {
  cfOrderId:    string;   // Cashfree's order ID (for checkout)
  orderId:      string;   // Our internal order ID
  checkoutUrl:  string;   // Hosted checkout URL
  sessionId:    string;   // For Cashfree.js embedded checkout
  expiresAt:    string;   // ISO8601
};

export type CashfreePaymentResult = {
  orderId:       string;
  cfOrderId:     string;
  paymentId:     string;
  paymentStatus: "SUCCESS" | "FAILED" | "PENDING" | "USER_DROPPED" | "VOID" | "CANCELLED" | "FLAGGED";
  amount:        number;
  currency:      string;
  paymentMethod: string;
  paymentTime:   string;
};

export type CashfreeRefundResult = {
  cfPaymentId?:      string;
  cfRefundId:        string;
  orderId:           string;
  refundId:          string;
  refundAmount:      number;
  refundCurrency:    string;
  /** Raw Cashfree refund_status (SUCCESS, PENDING, PENDING_APPROVAL, CANCELLED, ONHOLD, REJECTED, ...). Use normaliseRefundStatus(). */
  refundStatus:      string;
  refundNote:        string;
  statusDescription?: string;
  processedAt?:      string;
};

// ─── API client ────────────────────────────────────────────────────────────────

async function cfRequest<T>(
  path: string,
  options: { method: "GET" | "POST" | "PATCH"; body?: unknown; idempotencyKey?: string }
): Promise<{ ok: boolean; data: T; status: number; error?: string }> {
  // 10s timeout; GETs are retried (2x, exponential backoff + jitter), POST / PATCH never are.
  return cashfreeHttp<T>(getCashfreeConfig(), path, options);
}

// ─── Create a Cashfree order ────────────────────────────────────────────────────

/**
 * Creates a Cashfree payment order.
 * Called server-side immediately before showing the payment UI.
 * The cfOrderId is stored in our DB; never sent to the browser as authoritative.
 */
export async function createCashfreeOrder(params: {
  internalOrderId: string;  // Our PB-YYYY-NNNNN reference; sent as Cashfree order_id (unique per gateway order)
  amount:          number;  // Rupees. Callers pass expectedPaise(order) / 100 so create and verify agree exactly.
  token?:          string;  // Session token for return URL
  customerPhone?:  string;  // Optional — Cashfree can pre-fill
  /**
   * order_expiry_time (see gatewayExpiryFor: min(now + 20 min, orders.created_at + 30 min)). Defaults to
   * now + 20 min only for callers without a created_at.
   */
  expiresAt?:      Date;
}) {
  const { env, appBaseUrl } = getCashfreeConfig();
  const isHttps = appBaseUrl.startsWith("https://");

  const orderMeta: Record<string, string> = {};

  // In production mode, Cashfree strictly enforces that return_url & notify_url MUST be https.
  // In dev (http://localhost:3000), omit them so Cashfree doesn't reject with 400 invalid_url.
  if (isHttps) {
    const returnUrl = params.token
      ? `${appBaseUrl}/track/${params.internalOrderId}?k=${encodeURIComponent(params.token)}&new=1`
      : `${appBaseUrl}/track/${params.internalOrderId}?new=1`;
    orderMeta.return_url = returnUrl;
    orderMeta.notify_url = `${appBaseUrl}/api/payments/webhook`;
  } else if (env === "sandbox") {
    // Sandbox allows http URLs for local dev testing
    const returnUrl = params.token
      ? `${appBaseUrl}/track/${params.internalOrderId}?k=${encodeURIComponent(params.token)}&new=1`
      : `${appBaseUrl}/track/${params.internalOrderId}?new=1`;
    orderMeta.return_url = returnUrl;
  }

  const payload: Record<string, unknown> = {
    order_id:       params.internalOrderId,
    order_amount:   params.amount,
    order_currency: "INR",
    // Unpaid checkouts expire on Cashfree's side too, so the cleanup worker can see EXPIRED and delete the
    // documents. Doc: "Customers will not be able to make the payment beyond the time specified here"
    // (ISO 8601; the doc states no minimum or maximum, so any Cashfree-side limit is unchecked until sandbox).
    order_expiry_time: (params.expiresAt ?? new Date(Date.now() + 20 * 60_000)).toISOString(),
    customer_details: {
      customer_id:    params.internalOrderId,
      customer_phone: params.customerPhone ?? "9999999999",
    },
  };

  if (Object.keys(orderMeta).length > 0) {
    payload.order_meta = orderMeta;
  }

  const result = await cfRequest<{
    cf_order_id?: string;
    order_id?: string;
    payment_session_id?: string;
    order_expiry_time?: string;
    order_status?: string;
    message?: string;
    code?: string;
  }>("/orders", {
    method: "POST",
    body:   payload,
  });

  if (!result.ok) {
    const code = (result.data as { code?: string })?.code ?? "";
    throw new CashfreeApiError(result.error ?? "Failed to create Cashfree payment order", result.status, code);
  }
  if (!result.data.cf_order_id || !result.data.payment_session_id) {
    throw new CashfreeApiError("Cashfree returned an incomplete order", 502, "incomplete_order");
  }

  return {
    cfOrderId:   String(result.data.cf_order_id),
    sessionId:   result.data.payment_session_id,
    checkoutUrl: checkoutUrlFor(result.data.payment_session_id),
    expiresAt:   result.data.order_expiry_time ?? "",
    orderId:     params.internalOrderId,
  };
}

/**
 * Terminate Order: PATCH /orders/{order_id} {"order_status":"TERMINATED"}.
 * Doc (checked 2026-12): https://www.cashfree.com/docs/api-reference/payments/latest/orders/terminate
 * The doc says termination is asynchronous (TERMINATION_REQUESTED -> TERMINATED) and that an order with a payment
 * that moved to success "might not get terminated", so the response order_status must be checked. The doc page is the
 * "latest" API version (default x-api-version 2026-01-01); this client pins 2023-08-01, and whether that version
 * serves the same PATCH is NOT verified (BLOCKED_EXTERNAL: sandbox).
 * Best effort: never throws, because it runs on a customer request that must still answer "expired".
 * Only call it for an order that is unpaid locally.
 */
export async function terminateCashfreeOrder(orderId: string): Promise<{ requested: boolean; orderStatus?: string; error?: string }> {
  try {
    const result = await cfRequest<{ order_status?: string; message?: string }>(`/orders/${encodeURIComponent(orderId)}`, {
      method: "PATCH",
      body: { order_status: "TERMINATED" },
      idempotencyKey: uuidFromKey(`terminate_${orderId}`),
    });
    if (!result.ok) return { requested: false, error: `HTTP ${result.status}` };
    const st = (result.data.order_status ?? "").toUpperCase();
    return { requested: st === "TERMINATED" || st === "TERMINATION_REQUESTED", orderStatus: st };
  } catch (err) {
    return { requested: false, error: (err as Error).name };
  }
}

/**
 * Hosted-checkout redirect used ONLY as a last-resort fallback when the JS SDK cannot load.
 * UNCHECKED against current docs (the documented browser integration is the JS SDK
 * https://www.cashfree.com/docs/payments/online/web/redirect); kept because it already shipped.
 */
export function checkoutUrlFor(sessionId: string): string {
  return getCashfreeConfig().env === "production"
    ? `https://payments.cashfree.com/order/#${sessionId}`
    : `https://payments-test.cashfree.com/order/#${sessionId}`;
}

// ─── Verify payment status ─────────────────────────────────────────────────────

/**
 * Verify a payment by fetching the order's payments from Cashfree.
 * NEVER trust the browser for this — always verify server-side.
 *
 * `orderId` is the MERCHANT order id (our PB-YYYY-NNNNN, which create-order
 * sends to Cashfree as `order_id`), not the numeric cf_order_id that we store in
 * orders.cashfree_order_id. The caller must still compare `amount` with the
 * stored order (amountMatches) before settling.
 */
export async function verifyCashfreePayment(orderId: string): Promise<{
  paid:          boolean;
  paymentId:     string;
  paymentStatus: string;
  amount:        number;
  currency:      string;
  paymentMethod: string;
  paymentTime:   string;
}> {
  const result = await cfRequest<unknown>(`/orders/${encodeURIComponent(orderId)}/payments`, {
    method: "GET",
  });

  if (!result.ok) {
    throw new Error(result.error ?? "Failed to verify Cashfree payment");
  }

  const payments = normalisePaymentList(result.data);
  const successPayment = payments.find((p) => p.payment_status === "SUCCESS");

  if (!successPayment) {
    const latestPayment = payments[0];
    return {
      paid:          false,
      paymentId:     latestPayment?.cf_payment_id != null ? String(latestPayment.cf_payment_id) : "",
      paymentStatus: latestPayment?.payment_status ?? "PENDING",
      amount:        latestPayment?.payment_amount ?? 0,
      currency:      latestPayment?.payment_currency ?? "",
      paymentMethod: extractPaymentMethod(latestPayment?.payment_method ?? {}),
      paymentTime:   latestPayment?.payment_time ?? "",
    };
  }

  return {
    paid:          true,
    paymentId:     String(successPayment.cf_payment_id ?? ""),
    paymentStatus: "SUCCESS",
    amount:        successPayment.payment_amount ?? 0,
    // A missing currency must NOT default to INR: the caller requires an explicit INR.
    currency:      successPayment.payment_currency ?? "",
    paymentMethod: extractPaymentMethod(successPayment.payment_method ?? {}),
    paymentTime:   successPayment.payment_time ?? "",
  };
}

/**
 * Get Order, tolerant of "not found": returns null on 404 so callers can tell
 * "no gateway order yet" from "gateway unreachable" (which throws).
 * Includes payment_session_id, so a refresh can reuse the existing session
 * instead of creating a second gateway order.
 * Doc: https://www.cashfree.com/docs/api-reference/payments/latest/orders/get
 */
export async function findCashfreeOrder(orderId: string): Promise<GatewayOrderSnapshot | null> {
  const result = await cfRequest<{
    cf_order_id?: string | number;
    order_amount?: number;
    order_status?: string;
    payment_session_id?: string;
    order_expiry_time?: string;
  }>(`/orders/${encodeURIComponent(orderId)}`, { method: "GET" });
  if (result.status === 404) return null;
  if (!result.ok) {
    throw new CashfreeApiError(result.error ?? "Failed to fetch Cashfree order", result.status, (result.data as { code?: string })?.code ?? "");
  }
  return {
    cfOrderId: result.data.cf_order_id != null ? String(result.data.cf_order_id) : undefined,
    orderStatus: result.data.order_status,
    orderAmount: typeof result.data.order_amount === "number" ? result.data.order_amount : undefined,
    sessionId: result.data.payment_session_id,
    expiresAt: result.data.order_expiry_time,
  };
}

// ─── Order Pay: UPI QR / intent (server-side, opt-in) ───────────────────────────

/** UPI via Order Pay needs the S2S flag enabled on the Cashfree account; off unless explicitly enabled. */
export function isUpiDirectEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CASHFREE_ORDER_PAY_UPI ?? "").trim() === "true";
}

/**
 * Starts a UPI payment on an existing session. Channels (docs): `link` = intent,
 * `qrcode` = dynamic QR. NO card fields are ever handled here (cards need the PCI DSS flag
 * and go through the hosted checkout only).
 * Doc: https://www.cashfree.com/docs/api-reference/payments/latest/payments/order-pay
 * Response shapes were taken from the docs and are validated defensively; confirm against
 * the sandbox before enabling (BLOCKED_EXTERNAL).
 */
export async function startCashfreeUpiPayment(params: {
  sessionId: string;
  channel: "link" | "qrcode";
}): Promise<{ cfPaymentId: string; intentLinks: Record<string, string>; qrImage: string | null }> {
  const result = await cfRequest<{
    cf_payment_id?: string | number;
    channel?: string;
    data?: { payload?: Record<string, unknown> | string; url?: string | null };
  }>("/orders/sessions", {
    method: "POST",
    body: {
      payment_session_id: params.sessionId,
      payment_method: { upi: { channel: params.channel, upi_expiry_minutes: 10 } },
    },
  });
  if (!result.ok) {
    throw new CashfreeApiError(result.error ?? "Failed to start UPI payment", result.status, (result.data as { code?: string })?.code ?? "");
  }
  const payload = result.data.data?.payload;
  return {
    cfPaymentId: result.data.cf_payment_id != null ? String(result.data.cf_payment_id) : "",
    intentLinks: params.channel === "link" ? sanitiseUpiIntentLinks(payload) : {},
    qrImage:
      params.channel === "qrcode"
        ? sanitiseQrImage(typeof payload === "string" ? payload : (payload as Record<string, unknown> | undefined)?.qrcode)
        : null,
  };
}

/**
 * Get full order details from Cashfree by order ID.
 */
export async function getCashfreeOrder(orderId: string): Promise<{
  cfOrderId?: string;
  orderId?: string;
  orderAmount?: number;
  orderStatus?: string;
  createdAt?: string;
}> {
  const result = await cfRequest<{
    cf_order_id?: string;
    order_id?: string;
    order_amount?: number;
    order_status?: string;
    created_at?: string;
  }>(`/orders/${encodeURIComponent(orderId)}`, {
    method: "GET",
  });

  if (!result.ok) {
    throw new Error(result.error ?? `Order ${orderId} not found in Cashfree`);
  }

  return {
    cfOrderId:   result.data.cf_order_id,
    orderId:     result.data.order_id,
    orderAmount: result.data.order_amount,
    orderStatus: result.data.order_status,
    createdAt:   result.data.created_at,
  };
}

// ─── Cashfree Refund API ───────────────────────────────────────────────────────

/**
 * Initiates a refund for an order via Cashfree.
 * Cashfree v2023-08-01: POST /orders/{order_id}/refunds
 */
export async function createCashfreeRefund(params: {
  orderId:      string; // Internal order ID (e.g. PB-2026-00019)
  refundAmount: number; // Rupees (e.g. 10)
  refundId:     string; // Unique merchant refund reference (e.g. ref_PB-2026-00019_1)
  refundNote:   string; // Reason for refund
}): Promise<CashfreeRefundResult> {
  const result = await cfRequest<{
    cf_payment_id?:      string;
    cf_refund_id?:       string;
    order_id?:           string;
    refund_id?:          string;
    refund_amount?:      number;
    refund_currency?:    string;
    refund_status?:      string;
    refund_note?:        string;
    status_description?: string;
    created_at?:         string;
    message?:            string;
  }>(`/orders/${encodeURIComponent(params.orderId)}/refunds`, {
    method: "POST",
    // Cashfree documents x-idempotency-key as a UUID; derive one deterministically from the refund id.
    idempotencyKey: uuidFromKey(params.refundId),
    body: {
      refund_amount: params.refundAmount,
      refund_id:     params.refundId,
      refund_note:   params.refundNote.slice(0, 100),
      refund_speed:  "STANDARD",
    },
  });

  if (!result.ok || !result.data.cf_refund_id) {
    throw new Error(result.error ?? "Failed to initiate Cashfree refund");
  }

  return {
    cfPaymentId:       result.data.cf_payment_id,
    cfRefundId:        result.data.cf_refund_id,
    orderId:           result.data.order_id ?? params.orderId,
    refundId:          result.data.refund_id ?? params.refundId,
    refundAmount:      result.data.refund_amount ?? params.refundAmount,
    refundCurrency:    result.data.refund_currency ?? "INR",
    refundStatus:      result.data.refund_status ?? "PENDING",
    refundNote:        result.data.refund_note ?? params.refundNote,
    statusDescription: result.data.status_description,
    processedAt:       result.data.created_at,
  };
}

/**
 * Check the status of a specific refund on Cashfree.
 * GET /orders/{order_id}/refunds/{refund_id}
 */
export async function getCashfreeRefundStatus(
  orderId:  string,
  refundId: string
): Promise<CashfreeRefundResult> {
  const result = await cfRequest<{
    cf_payment_id?:      string;
    cf_refund_id?:       string;
    order_id?:           string;
    refund_id?:          string;
    refund_amount?:      number;
    refund_currency?:    string;
    refund_status?:      string;
    refund_note?:        string;
    status_description?: string;
    created_at?:         string;
  }>(`/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`, {
    method: "GET",
  });

  if (!result.ok || !result.data.cf_refund_id) {
    throw new Error(result.error ?? "Failed to fetch refund status from Cashfree");
  }

  return {
    cfPaymentId:       result.data.cf_payment_id,
    cfRefundId:        result.data.cf_refund_id,
    orderId:           result.data.order_id ?? orderId,
    refundId:          result.data.refund_id ?? refundId,
    refundAmount:      result.data.refund_amount ?? 0,
    refundCurrency:    result.data.refund_currency ?? "INR",
    refundStatus:      result.data.refund_status ?? "PENDING",
    refundNote:        result.data.refund_note ?? "",
    statusDescription: result.data.status_description,
    processedAt:       result.data.created_at,
  };
}

/**
 * Every refund Cashfree holds for an order, including ones made in the merchant dashboard.
 * GET /orders/{order_id}/refunds (order_id = OUR PB-YYYY-NNNNN reference)
 * https://www.cashfree.com/docs/api-reference/payments/latest/refunds/get-all-refunds-for-an-order
 */
export async function listCashfreeRefunds(orderId: string): Promise<Record<string, unknown>[]> {
  const result = await cfRequest<unknown>(`/orders/${encodeURIComponent(orderId)}/refunds`, { method: "GET" });
  if (!result.ok) throw new CashfreeApiError(result.error ?? "Failed to list refunds", result.status, (result.data as { code?: string })?.code ?? "");
  return Array.isArray(result.data) ? (result.data as Record<string, unknown>[]) : [];
}

function extractPaymentMethod(method: Record<string, unknown>): string {
  if (method.upi)         return "upi";
  if (method.card)        return "card";
  if (method.netbanking)  return "netbanking";
  if (method.wallet)      return "wallet";
  if (method.emi)         return "emi";
  return "unknown";
}

// ─── Webhook signature verification ────────────────────────────────────────────

/**
 * Verify the Cashfree webhook signature.
 *
 * Cashfree signs webhooks using HMAC-SHA256:
 *   1. Concatenate: timestamp + raw request body (as string)
 *   2. Compute HMAC-SHA256 using CASHFREE_WEBHOOK_SECRET (or the client secret) as the key
 *   3. Base64-encode the result
 *   4. Compare with the x-webhook-signature header
 */
export function verifyCashfreeWebhookSignature(
  rawBody:   string,
  timestamp: string,
  signature: string
): boolean {
  const { webhookSecret } = getCashfreeConfig();
  if (!webhookSecret) {
    console.error("[cashfree] Webhook secret / client secret not set — cannot verify webhook");
    return false;
  }
  return verifyWebhookSignature(rawBody, timestamp, signature, webhookSecret);
}

// ─── Environment check ─────────────────────────────────────────────────────────

export function cashfreeEnv(): "sandbox" | "production" {
  return getCashfreeConfig().env;
}

export function isCashfreeConfigured(): boolean {
  const { clientId, clientSecret } = getCashfreeConfig();
  return Boolean(clientId && clientSecret);
}
