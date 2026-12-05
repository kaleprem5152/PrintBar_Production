/**
 * POST /api/payments/webhook
 *
 * Receives Cashfree payment/refund webhooks. Decision logic lives in
 * processCashfreeWebhook (src/lib/server/payments-core.ts, unit-tested); this
 * file only wires it to the database.
 *
 * Status contract:
 *   401 bad signature or stale timestamp | 400 body is not JSON | 503 secret missing
 *   200 unknown event / unknown order / already processed / amount mismatch (recorded)
 *   500 transient DB or processing error -> Cashfree retries
 *
 * Security:
 * - HMAC-SHA256 over the RAW body (read with req.text() before any parsing)
 * - Order id AND amount must match the stored order before an order is marked paid
 * - Settlement is one atomic, one-way guarded UPDATE (settleConfirmedPayment):
 *   duplicate events never create a second PIN or payment row
 *
 * Documentation: https://www.cashfree.com/docs/payments/online/webhooks/signature-verification
 */
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { orders, refundTransactions } from "@/db/schema";
import { canMarkPaid } from "@/lib/server/security";
import { getCashfreeConfig } from "@/lib/server/cashfree";
import {
  processCashfreeWebhook,
  toPaise,
  webhookToleranceFromEnv,
  type WebhookDeps,
} from "@/lib/server/payments-core";
import { logAuditEvent, markPaymentFailed, settleConfirmedPayment, syncOrderToPrintJob } from "@/lib/server/orders";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const rawBody = await req.text();

  const deps: WebhookDeps = {
    secret: getCashfreeConfig().webhookSecret,
    now: () => Date.now(),
    toleranceSeconds: webhookToleranceFromEnv(),
    isPayable: canMarkPaid,
    log: (m) => console.log(`[webhook] ${m}`),

    loadOrder: async (orderId) => {
      const [o] = await db.select().from(orders).where(eq(orders.orderId, orderId));
      return o ? { id: o.id, orderId: o.orderId, status: o.status, amount: o.amount, amountPaise: o.amountPaise } : null;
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

    applyRefundEvent: async ({ eventType, data, orderId }) => {
      const refund = data.refund ?? {};
      const cfRefundId = refund.cf_refund_id != null ? String(refund.cf_refund_id) : undefined;
      const rfStatus = String(refund.refund_status ?? "").toUpperCase();
      const rfAmount = Number(refund.refund_amount ?? 0);
      const now = new Date();

      if (rfStatus === "SUCCESS") {
        await db
          .update(orders)
          .set({ refundStatus: "REFUNDED", refundedAmount: Math.round(rfAmount), updatedAt: now })
          .where(eq(orders.orderId, orderId));
        if (cfRefundId) {
          await db
            .update(refundTransactions)
            .set({ status: "SUCCESS", completedAmount: rfAmount, completedAt: now, updatedAt: now })
            .where(eq(refundTransactions.cashfreeRefundId, cfRefundId));
        }
        await logAuditEvent({ eventType: "refund_completed", orderId, details: { cfRefundId, amount: rfAmount, source: "webhook", eventType } });
      } else if (rfStatus === "FAILED") {
        await db.update(orders).set({ refundStatus: "REFUND_FAILED", updatedAt: now }).where(eq(orders.orderId, orderId));
        if (cfRefundId) {
          await db
            .update(refundTransactions)
            .set({ status: "FAILED", failureReason: refund.status_description || "Cashfree reported failed", updatedAt: now })
            .where(eq(refundTransactions.cashfreeRefundId, cfRefundId));
        }
      }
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
