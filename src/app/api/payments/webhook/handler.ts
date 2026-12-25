/**
 * The ONE Cashfree webhook implementation.
 *
 * Both URLs delegate here, so the verified code path is identical whichever one the
 * Cashfree dashboard points at:
 *   POST /api/payments/webhook      (the notify_url PrintBar sends with every order)
 *   POST /api/webhooks/cashfree     (legacy URL, documented in the admin console)
 * Before this module existed the second URL only understood REFUND_STATUS_WEBHOOK and
 * answered 200 to every PAYMENT_* event, so a dashboard pointed at it never settled a payment.
 *
 * Decision logic is processCashfreeWebhook (src/lib/server/payments-core.ts, unit-tested);
 * this file only wires it to the database.
 *
 * Status contract:
 *   401 bad signature or stale timestamp | 400 body is not JSON | 503 secret missing
 *   200 unknown event / unknown order / already processed / amount mismatch (recorded)
 *   500 transient DB or processing error -> Cashfree retries
 *
 * Signature: base64(HMAC-SHA256(secret, x-webhook-timestamp + rawBody)) over the RAW body,
 * compared timing-safely. https://www.cashfree.com/docs/payments/online/webhooks/signature-verification
 * Delivery is at-least-once and unordered; every handler below is idempotent and monotonic.
 * Secrets, signatures and card data are never logged.
 */
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { applyGatewayRefund, type GatewayRefund } from "@/lib/server/refund-gateway";
import { canMarkPaid } from "@/lib/server/security";
import { getCashfreeConfig } from "@/lib/server/cashfree";
import {
  processCashfreeWebhook,
  resolveWebhookSecret,
  toPaise,
  webhookToleranceFromEnv,
  type WebhookDeps,
} from "@/lib/server/payments-core";
import { logAuditEvent, markPaymentFailed, settleConfirmedPayment, syncOrderToPrintJob } from "@/lib/server/orders";

export async function handleCashfreeWebhook(req: Request): Promise<Response> {
  const rawBody = await req.text(); // raw bytes as text, before any parsing

  const deps: WebhookDeps = {
    // Missing / unreadable config -> "" -> processCashfreeWebhook answers the documented 503 (never a bare 500).
    secret: resolveWebhookSecret(() => getCashfreeConfig().webhookSecret),
    now: () => Date.now(),
    toleranceSeconds: webhookToleranceFromEnv(),
    isPayable: canMarkPaid,
    log: (m) => console.log(`[webhook] ${m}`),

    loadOrder: async (orderId) => {
      const [o] = await db.select().from(orders).where(eq(orders.orderId, orderId));
      return o
        ? {
            id: o.id,
            orderId: o.orderId,
            status: o.status,
            amount: o.amount,
            amountPaise: o.amountPaise,
            cashfreeOrderId: o.cashfreeOrderId,
            cashfreePaymentId: o.cashfreePaymentId,
          }
        : null;
    },

    settlePaid: async ({ order, cfPaymentId, paymentMethod, paymentAmount, eventType, paymentTime }) => {
      const r = await settleConfirmedPayment({
        orderId: order.orderId,
        paymentId: cfPaymentId,
        paymentMethod,
        amountPaise: toPaise(paymentAmount),
        source: "webhook",
        webhookPayload: { type: eventType, payment_time: paymentTime }, // no PII stored
      });
      if (r.transitioned) {
        await logAuditEvent({
          eventType: "payment_success",
          orderId: order.orderId,
          details: { cfPaymentId, amount: paymentAmount, method: paymentMethod, source: "webhook" },
        });
      }
      return { transitioned: r.transitioned };
    },

    settleFailed: async ({ order, cfPaymentId, paymentStatus }) => {
      const moved = await markPaymentFailed({ orderId: order.orderId, cfPaymentId, paymentStatus });
      if (moved) {
        await logAuditEvent({ eventType: "payment_failed", orderId: order.orderId, details: { cfPaymentId, paymentStatus } });
      }
    },

    recordRejected: async ({ orderId, reason, details }) => {
      console.error(`[webhook] Rejected payment event for ${orderId}: ${reason}`);
      await logAuditEvent({ eventType: "payment_failed", orderId, details: { reason, ...details } });
    },

    // Both refund stores, plus refunds made directly in the Cashfree dashboard: see refund-gateway.ts.
    applyRefundEvent: async ({ data, orderId }) => {
      await applyGatewayRefund(orderId, (data.refund ?? {}) as GatewayRefund, "webhook");
      await syncOrderToPrintJob(orderId);
    },
  };

  const result = await processCashfreeWebhook(
    {
      rawBody,
      timestamp: req.headers.get("x-webhook-timestamp") ?? "",
      signature: req.headers.get("x-webhook-signature") ?? "",
    },
    deps,
  );
  if (result.status === 401) console.error("[webhook] Signature or timestamp verification failed");
  return new Response(result.body, { status: result.status });
}
