import "server-only";
import { and, asc, gt, inArray, lt } from "drizzle-orm";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { getCashfreeOrder, isCashfreeConfigured, verifyCashfreePayment } from "@/lib/server/cashfree";
import { logAuditEvent, markPaymentFailed, settleConfirmedPayment, type OrderRow } from "@/lib/server/orders";
import { amountMatches, reconcileOrderState, toPaise, type ReconcileOutcome } from "@/lib/server/payments-core";

export type ReconciliationResult = {
  orderId: string;
  cashfreeOrderId: string;
  status: ReconcileOutcome["status"] | "failed" | "skipped";
  message: string;
  paymentId?: string;
};

export type ReconciliationSummary = {
  totalChecked: number;
  totalReconciled: number;
  totalMarkedFailed: number;
  results: ReconciliationResult[];
};

/**
 * reconcilePendingPayments: pending-payment recovery. Call it from a scheduler
 * (the worker stream owns scheduling; this file starts no timer).
 *
 * Call contract
 *  - Safe to call repeatedly and concurrently from several processes: every
 *    state change goes through settleConfirmedPayment / markPaymentFailed, which
 *    are single guarded UPDATEs (an order becomes paid once, PIN issued once).
 *  - Selects orders in `pending_payment` / `payment_pending` (plus `payment_failed`
 *    when includeFailed=true, because Cashfree may confirm after a failed attempt)
 *    that have a real Cashfree order, were created at least `minAgeMinutes` ago and
 *    at most `maxAgeHours` ago, oldest first, at most `limit` per run.
 *  - Cashfree success + exact amount match -> order `paid`, PIN issued.
 *    Amount mismatch -> NOT paid, audited, reported as `amount_mismatch`.
 *    Cashfree order EXPIRED/TERMINATED and no success -> `payment_failed`.
 *    Anything else (still ACTIVE, Cashfree unreachable) -> unchanged, retried next run.
 *  - Never throws for a single order (errors come back per order as status
 *    "failed"); throws only if the candidate query itself fails, so the scheduler
 *    should catch, log and retry on its next tick. Suggested cadence: every 2-5 min
 *    with minAgeMinutes=5 (the webhook normally wins within seconds).
 *  - Returns { totalChecked, totalReconciled, totalMarkedFailed, results }. Results
 *    never contain PINs.
 *  - Needs Cashfree credentials (see getCashfreeConfig) and database access; if
 *    Cashfree is not configured it returns an empty summary.
 */
export async function reconcilePendingPayments(
  opts: { minAgeMinutes?: number; maxAgeHours?: number; limit?: number; includeFailed?: boolean } = {},
): Promise<ReconciliationSummary> {
  const { minAgeMinutes = 5, maxAgeHours = 48, limit = 50, includeFailed = false } = opts;
  const summary: ReconciliationSummary = { totalChecked: 0, totalReconciled: 0, totalMarkedFailed: 0, results: [] };
  if (!isCashfreeConfigured()) return summary;

  const now = Date.now();
  const statuses: Array<"pending_payment" | "payment_pending" | "payment_failed"> = includeFailed
    ? ["pending_payment", "payment_pending", "payment_failed"]
    : ["pending_payment", "payment_pending"];

  const candidates = await db
    .select()
    .from(orders)
    .where(
      and(
        inArray(orders.status, statuses),
        lt(orders.createdAt, new Date(now - minAgeMinutes * 60_000)),
        gt(orders.createdAt, new Date(now - maxAgeHours * 3_600_000)),
      ),
    )
    .orderBy(asc(orders.createdAt))
    .limit(limit);

  summary.totalChecked = candidates.length;

  for (const order of candidates) {
    const cfRef = order.cashfreeOrderId ?? "";
    if (!cfRef || cfRef.startsWith("sim_") || order.isDemo) {
      summary.results.push({ orderId: order.orderId, cashfreeOrderId: cfRef, status: "skipped", message: "No live Cashfree order." });
      continue;
    }
    try {
      // Cashfree is queried by the merchant order id (order.orderId), which
      // create-order sends as `order_id`.
      const outcome = await reconcileOrderState(order, {
        fetchState: async (orderId) => {
          const p = await verifyCashfreePayment(orderId);
          let orderStatus: string | undefined;
          if (!p.paid) orderStatus = (await getCashfreeOrder(orderId)).orderStatus;
          return { paid: p.paid, paymentId: p.paymentId, amount: p.amount, currency: p.currency, paymentMethod: p.paymentMethod, orderStatus };
        },
        settlePaid: async (a) => {
          const r = await settleConfirmedPayment({ ...a, source: "reconciliation" });
          if (r.transitioned) {
            await logAuditEvent({
              eventType: "payment_success",
              orderId: a.orderId,
              details: { cfPaymentId: a.paymentId, amountPaise: a.amountPaise, source: "reconciliation_worker" },
            });
          }
          return { transitioned: r.transitioned };
        },
        markFailed: async (a) => {
          const moved = await markPaymentFailed({ orderId: a.orderId, paymentStatus: a.paymentStatus });
          if (moved) {
            await logAuditEvent({
              eventType: "payment_failed",
              orderId: a.orderId,
              details: { reason: `cashfree_order_${a.paymentStatus.toLowerCase()}`, source: "reconciliation_worker" },
            });
          }
          return moved;
        },
        recordMismatch: async (a) => {
          await logAuditEvent({
            eventType: "payment_failed",
            orderId: a.orderId,
            details: { reason: "amount_mismatch", source: "reconciliation_worker", ...a.details },
          });
        },
      });
      if (outcome.status === "reconciled") summary.totalReconciled++;
      if (outcome.status === "marked_failed") summary.totalMarkedFailed++;
      summary.results.push({
        orderId: order.orderId,
        cashfreeOrderId: cfRef,
        status: outcome.status,
        message: outcome.message,
        paymentId: "paymentId" in outcome ? outcome.paymentId : undefined,
      });
    } catch (err) {
      summary.results.push({ orderId: order.orderId, cashfreeOrderId: cfRef, status: "failed", message: (err as Error).message });
    }
  }
  return summary;
}

/**
 * Admin-triggered variant used by /api/admin/reconciliation (kept for
 * compatibility): also retries orders whose first attempt failed; minimum age 1 minute.
 */
export async function reconcilePendingOrders(maxAgeHours = 48): Promise<ReconciliationSummary> {
  return reconcilePendingPayments({ minAgeMinutes: 1, maxAgeHours, includeFailed: true });
}

/**
 * Used by POST /api/payments/verify and GET /api/orders/[id] (browser-driven
 * checks). A redirect or client claim is never proof: this asks Cashfree for the
 * payment list of the merchant order id, requires a SUCCESS payment whose amount
 * and currency match the stored order, and only then settles (PIN issued once).
 *  - "settled":  order is now paid (also when another path got there first)
 *  - "pending":  Cashfree has no successful payment yet
 *  - "mismatch": Cashfree shows a success with a different amount; NOT paid, audited
 * Throws if Cashfree or the DB is unreachable.
 */
export async function confirmAndSettleOrder(
  order: Pick<OrderRow, "orderId" | "amount" | "amountPaise">,
  source: "verify" | "poll",
): Promise<
  | { state: "settled"; order: OrderRow; transitioned: boolean }
  | { state: "pending"; /** latest payment attempt status at the gateway (PENDING, FAILED, USER_DROPPED, ...) or "" when none */ gatewayPaymentStatus: string }
  | { state: "mismatch" }
> {
  const p = await verifyCashfreePayment(order.orderId);
  if (!p.paid || !p.paymentId) return { state: "pending", gatewayPaymentStatus: p.paymentStatus === "PENDING" && !p.paymentId ? "" : p.paymentStatus };
  if (!amountMatches(p.amount, order) || p.currency !== "INR") {
    await logAuditEvent({
      eventType: "payment_failed",
      orderId: order.orderId,
      details: { reason: "amount_mismatch", source, receivedAmount: p.amount, currency: p.currency, cfPaymentId: p.paymentId },
    });
    return { state: "mismatch" };
  }
  const r = await settleConfirmedPayment({
    orderId: order.orderId,
    paymentId: p.paymentId,
    paymentMethod: p.paymentMethod,
    amountPaise: toPaise(p.amount),
    source,
  });
  if (r.transitioned) {
    await logAuditEvent({
      eventType: "payment_success",
      orderId: order.orderId,
      details: { cfPaymentId: p.paymentId, amount: p.amount, source: source === "verify" ? "verify_endpoint" : "status_poll" },
    });
  }
  return { state: "settled", order: r.order, transitioned: r.transitioned };
}
