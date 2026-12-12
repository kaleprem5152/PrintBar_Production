import { normaliseRefundStatus, resolveCashfreeConfig, uuidFromKey } from "@/lib/server/payments-core";

/**
 * Cashfree Payments (PG v2023-08-01) server-side client (admin refund engine).
 * Credentials come ONLY from environment variables and are never returned to the browser.
 * Canonical: CASHFREE_CLIENT_ID, CASHFREE_CLIENT_SECRET, CASHFREE_ENV=sandbox|production,
 * CASHFREE_WEBHOOK_SECRET (optional; defaults to the client secret).
 * Deprecated fallbacks still accepted: CASHFREE_APP_ID, CASHFREE_SECRET_KEY.
 * All reading goes through resolveCashfreeConfig (src/lib/server/payments-core.ts).
 */
export class GatewayError extends Error {
  status: number;
  retryable: boolean;
  // No TS parameter properties: this module is imported by tests under node's type-stripping mode.
  constructor(status: number, message: string, retryable = false) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

export function cashfreeStatus() {
  const c = resolveCashfreeConfig(process.env);
  return {
    configured: !!(c.clientId && c.clientSecret),
    environment: c.env,
    appIdHint: c.clientId ? `${c.clientId.slice(0, 3)}••••••••` : null,
    secretSet: !!c.clientSecret,
    webhookSecretSet: !!c.webhookSecret,
  };
}

async function cf<T>(path: string, init: RequestInit = {}): Promise<T> {
  const st = cashfreeStatus();
  if (!st.configured) throw new GatewayError(503, "Cashfree credentials are not configured on this backend");
  const cfg = resolveCashfreeConfig(process.env);
  const base = cfg.baseUrl;
  let res: Response;
  try {
    res = await fetch(base + path, {
      ...init,
      signal: AbortSignal.timeout(15_000),
      headers: {
        "content-type": "application/json",
        "x-api-version": cfg.apiVersion,
        "x-client-id": cfg.clientId,
        "x-client-secret": cfg.clientSecret,
        ...(init.headers ?? {}),
      },
    });
  } catch {
    throw new GatewayError(0, "Cashfree is unreachable", true);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new GatewayError(res.status, String(data.message ?? `Gateway error ${res.status}`), res.status >= 500);
  return data as T;
}

export type CfRefund = { cf_refund_id?: string | number; refund_id: string; refund_status?: string; status_description?: string };

export const cfCreateRefund = (p: { orderId: string; refundId: string; amountPaise: number; note: string }) =>
  cf<CfRefund>(`/orders/${encodeURIComponent(p.orderId)}/refunds`, {
    method: "POST",
    // Cashfree documents x-idempotency-key as a UUID (same derivation as the payments ledger client).
    headers: { "x-idempotency-key": uuidFromKey(p.refundId) },
    body: JSON.stringify({
      refund_amount: p.amountPaise / 100,
      refund_id: p.refundId,
      refund_note: p.note.slice(0, 100),
      refund_speed: "STANDARD",
    }),
  });

export const cfGetRefund = (orderId: string, refundId: string) =>
  cf<CfRefund>(`/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`);

export type CfPayment = { cf_payment_id: string | number; payment_status: string; payment_amount: number; payment_method?: Record<string, unknown> };
export const cfGetOrderPayments = (orderId: string) => cf<CfPayment[]>(`/orders/${encodeURIComponent(orderId)}/payments`);

/**
 * Map Cashfree refund status → admin-ledger status, through the SAME normaliser the webhook / refund_transactions
 * path uses (normaliseRefundStatus): SUCCESS = success; FAILED / CANCELLED / REJECTED = failed;
 * PENDING / PENDING_APPROVAL / ONHOLD / unknown = still processing. (REJECTED used to fall through to "processing"
 * here while the webhook treated it as failed, so the two ledgers disagreed on the same refund.)
 */
export function mapRefundStatus(s: string | undefined): "processing" | "success" | "failed" {
  switch (normaliseRefundStatus(s)) {
    case "SUCCESS":
      return "success";
    case "FAILED":
      return "failed";
    default:
      return "processing";
  }
}
