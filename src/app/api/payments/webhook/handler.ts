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
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { orders, refundTransactions, refunds } from "@/db/schema";
import { audit } from "@/lib/api";
import { applyRefundStatus } from "@/lib/refunds";
import { canMarkPaid } from "@/lib/server/security";
import { getCashfreeConfig } from "@/lib/server/cashfree";
import {
  matchRefundRow,
  normaliseRefundStatus,
  planRefundTransition,
  processCashfreeWebhook,
  sumCompletedRefunds,
  toPaise,
  webhookToleranceFromEnv,
  type WebhookDeps,
} from "@/lib/server/payments-core";
import { logAuditEvent, markPaymentFailed, settleConfirmedPayment, syncOrderToPrintJob } from "@/lib/server/orders";

export async function handleCashfreeWebhook(req: Request): Promise<Response> {
  const rawBody = await req.text(); // raw bytes as text, before any parsing

  const deps: WebhookDeps = {
    secret: getCashfreeConfig().webhookSecret,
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

    applyRefundEvent: async ({ eventType, data, orderId }) => {
      const refund = (data.refund ?? {}) as Record<string, unknown>;
      const gw = normaliseRefundStatus(refund.refund_status);
      const now = new Date();

      // Store 1: orders / refund_transactions (executeOrderRefund + syncPendingRefunds).
      const rows = await db.select().from(refundTransactions).where(eq(refundTransactions.orderId, orderId));
      const row = matchRefundRow(rows, refund);
      if (row) {
        const plan = planRefundTransition(row.status, gw);
        if (plan === "apply_success") {
          const rfAmount = Number(refund.refund_amount);
          const completed = Number.isFinite(rfAmount) && rfAmount > 0 ? Math.min(rfAmount, row.requestedAmount) : row.requestedAmount;
          await db.transaction(async (tx) => {
            const [done] = await tx
              .update(refundTransactions)
              .set({ status: "REFUNDED", completedAmount: completed, completedAt: now, updatedAt: now })
              .where(and(eq(refundTransactions.id, row.id), inArray(refundTransactions.status, ["REFUND_REQUESTED", "REFUND_PROCESSING", "REFUND_FAILED", "PENDING"])))
              .returning();
            if (!done) return; // a duplicate/concurrent delivery already applied it
            const all = await tx.select().from(refundTransactions).where(eq(refundTransactions.orderId, orderId));
            const total = sumCompletedRefunds(all);
            const [ord] = await tx.select().from(orders).where(eq(orders.orderId, orderId));
            const full = !!ord && total >= ord.amount;
            // Summed (never overwritten); "refunded" only once the whole amount is back.
            await tx
              .update(orders)
              .set({ refundStatus: full ? "REFUNDED" : "PARTIALLY_REFUNDED", refundedAmount: total, updatedAt: now })
              .where(eq(orders.orderId, orderId));
            if (full) await tx.update(orders).set({ status: "refunded" }).where(and(eq(orders.orderId, orderId), eq(orders.status, "refund_pending")));
          });
          await logAuditEvent({ eventType: "refund_completed", orderId, details: { cfRefundId: row.cashfreeRefundId, amount: completed, source: "webhook", eventType } });
        } else if (plan === "apply_failed") {
          const [failed] = await db
            .update(refundTransactions)
            .set({ status: "REFUND_FAILED", failureReason: String(refund.status_description ?? "") || "Cashfree reported the refund as failed", updatedAt: now })
            .where(and(eq(refundTransactions.id, row.id), inArray(refundTransactions.status, ["REFUND_REQUESTED", "REFUND_PROCESSING", "PENDING"])))
            .returning();
          if (failed) {
            await db.update(orders).set({ refundStatus: "REFUND_FAILED", updatedAt: now }).where(and(eq(orders.orderId, orderId), eq(orders.refundStatus, "REFUND_PROCESSING")));
          }
        }
      }

      // Store 2: admin console refunds (src/lib/refunds.ts), keyed by our refund reference.
      // applyRefundStatus is row-locked and terminal-state aware (success is never downgraded).
      const merchantRefundId = refund.refund_id != null ? String(refund.refund_id) : "";
      if (merchantRefundId) {
        const [adminRow] = await db.select().from(refunds).where(eq(refunds.refundRef, merchantRefundId));
        if (adminRow) {
          await applyRefundStatus(adminRow.id, gw === "SUCCESS" ? "success" : gw === "FAILED" ? "failed" : "processing", {
            gatewayRefundId: refund.cf_refund_id != null ? String(refund.cf_refund_id) : undefined,
            gatewayStatus: refund.refund_status != null ? String(refund.refund_status) : undefined,
            message: refund.status_description != null ? String(refund.status_description) : undefined,
          });
          await audit({ user: null }, "refund.webhook", "refund", adminRow.refundRef, { gatewayStatus: refund.refund_status ?? null });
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
