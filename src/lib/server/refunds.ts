import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { orders, refundTransactions, refunds as adminRefunds, type OrderRow } from "@/db/schema";
import { createCashfreeRefund, getCashfreeRefundStatus } from "./cashfree";
import { logAuditEvent, syncOrderToPrintJob, transitionOrder } from "./orders";
import {
  ADMIN_ACTIVE_REFUND_STATUSES,
  crossLedgerRefundBlock,
  deriveRefundId,
  isFullyRefunded,
  isPgUniqueViolation,
  merchantRefundIdOf,
  normaliseRefundStatus,
  paidPaiseOf,
  prorateRefundPaise,
  refundCeilingRupees,
  sumCompletedRefunds,
} from "./payments-core";

// Same shape transitionOrder accepts (kept in sync with orders.ts rather than re-declared).
type Tx = NonNullable<Parameters<typeof transitionOrder>[1]>;
type OrderStatusValue = OrderRow["status"];

/**
 * Moves the order through the central transitionOrder (compare-and-set, audited, PIN released on terminal
 * states) and writes the refund columns in the same UPDATE. If the move is not possible (already in that status,
 * or the table forbids it) the refund columns are still written WITHOUT touching `status`: a refund that already
 * happened at the gateway must always be recorded, so this never throws for a refused transition.
 */
async function moveOrderWithRefundFields(
  tx: Tx,
  p: { orderId: string; to: OrderStatusValue; from?: readonly string[]; actor: string; reason: string; set: Record<string, unknown>; now: Date },
): Promise<{ moved: boolean; code?: string }> {
  const r = await transitionOrder({ orderId: p.orderId, to: p.to, from: p.from, actor: p.actor, reason: p.reason, set: p.set, now: p.now }, tx);
  if (r.ok && !r.noop) return { moved: true };
  await tx.update(orders).set({ ...(p.set as Partial<typeof orders.$inferInsert>), updatedAt: p.now }).where(eq(orders.orderId, p.orderId));
  return { moved: false, code: r.ok ? "noop" : r.code };
}

/**
 * Whole rupees refunded for an order across BOTH ledgers: refund_transactions (this file / webhook) and the admin
 * console `refunds` mirror (src/lib/refunds.ts, successful rows). orders.refunded_amount must be this sum, not
 * one ledger's own total, or a second refund on the other ledger would overwrite the first.
 */
export async function refundedPaiseAcrossLedgers(tx: Tx, orderId: string): Promise<number> {
  const rt = await tx.select().from(refundTransactions).where(eq(refundTransactions.orderId, orderId));
  const admin = await tx
    .select({ paise: adminRefunds.amountPaise })
    .from(adminRefunds)
    .where(and(eq(adminRefunds.jobId, orderId), eq(adminRefunds.status, "success")));
  return sumCompletedRefunds(rt) * 100 + admin.reduce((s, r) => s + r.paise, 0);
}

export async function refundedRupeesAcrossLedgers(tx: Tx, orderId: string): Promise<number> {
  return Math.round((await refundedPaiseAcrossLedgers(tx, orderId)) / 100);
}

/**
 * Applies a COMPLETED refund to the order row (call inside the transaction that marked the refund row done).
 *   - everything refundable is back  -> order `refunded` (via refund_pending when it was not already there)
 *   - part is back, order is in refund_pending -> `failed` (same as the admin ledger; failed -> refund_pending
 *     stays possible for the rest), refund_status PARTIALLY_REFUNDED
 *   - part is back, any other status -> status untouched, refund columns only
 */
export async function applyRefundCompletionToOrder(
  tx: Tx,
  p: { orderId: string; now: Date; actor: string; reason: string },
): Promise<{ full: boolean; total: number; moved: boolean }> {
  const [ord] = await tx.select().from(orders).where(eq(orders.orderId, p.orderId));
  if (!ord) return { full: false, total: 0, moved: false };
  const total = await refundedRupeesAcrossLedgers(tx, p.orderId);
  const full = isFullyRefunded(total, ord);
  const set: Record<string, unknown> = { refundStatus: full ? "REFUNDED" : "PARTIALLY_REFUNDED", refundedAmount: total, ...(full ? { refundableAmount: 0 } : {}) };
  let moved = false;
  if (full) {
    if (ord.status !== "refunded") {
      let cur: string = ord.status;
      if (cur !== "refund_pending" && cur !== "requires_manual_review") {
        const r1 = await transitionOrder({ orderId: p.orderId, to: "refund_pending", actor: p.actor, reason: p.reason, now: p.now }, tx);
        if (r1.ok) cur = "refund_pending";
      }
      if (cur === "refund_pending" || cur === "requires_manual_review") {
        moved = (await moveOrderWithRefundFields(tx, { orderId: p.orderId, to: "refunded", from: ["refund_pending", "requires_manual_review"], actor: p.actor, reason: p.reason, set, now: p.now })).moved;
        return { full, total, moved };
      }
    }
  } else if (ord.status === "refund_pending") {
    moved = (await moveOrderWithRefundFields(tx, { orderId: p.orderId, to: "failed", from: ["refund_pending"], actor: p.actor, reason: `${p.reason} (partial)`, set, now: p.now })).moved;
    return { full, total, moved };
  }
  await tx.update(orders).set({ ...(set as Partial<typeof orders.$inferInsert>), updatedAt: p.now }).where(eq(orders.orderId, p.orderId));
  return { full, total, moved };
}

export type RefundScenario =
  | "kiosk_unreachable"
  | "printer_offline"
  | "hardware_failure_before_print"
  | "hardware_failure_partial_print"
  | "unverified_physical_output"
  | "job_cancelled"
  | "admin_manual_refund"
  | "payment_reconciliation_anomaly";

export type RefundCalculation = {
  orderId:          string;
  totalPaid:        number; // in Rupees (orders.amount)
  /** Exact amount collected, in paise (paid_amount_paise, else amount_paise). */
  totalPaidPaise:   number;
  sheetsExpected:   number;
  sheetsPrinted:    number;
  ratePerSheet:     number; // whole rupees, display only; money is computed in paise
  earnedAmount:     number; // in Rupees
  refundableAmount: number; // in whole Rupees, floor of the unearned paise (never exceeds what was collected)
  refundablePaise:  number;
  isPartial:        boolean;
  requiresReview:   boolean;
  reason:           string;
};

/**
 * Calculates the exact refundable amount based on verified physical output.
 * If physical output cannot be reliably verified, flags as requiresReview: true.
 *
 * Money is prorated from the PAID amount in paise (amount_paise / paid_amount_paise), never from
 * orders.rate_applied (an integer of rupees that rounds a non-whole-rupee admin price).
 */
export function calculateRefundAmount(order: OrderRow, verifiedSheetsPrinted?: number): RefundCalculation {
  const totalPaidPaise = paidPaiseOf(order);
  const totalPaid = order.amount;
  const fullRefundRupees = refundCeilingRupees(order);
  const sheetsExpected = order.physicalSheets || Math.max(1, Math.ceil(order.pagesToPrint / (order.pagesPerSheet || 1)));
  const ratePerSheet = Math.max(1, Math.round(totalPaidPaise / sheetsExpected / 100));

  // If verified output is passed explicitly, use it; otherwise use order.sheetsPrinted
  const sheetsPrinted = verifiedSheetsPrinted !== undefined ? verifiedSheetsPrinted : (order.sheetsPrinted || 0);

  // If printer reported partial progress but output verification is uncertain
  if (sheetsPrinted > 0 && order.status === "requires_manual_review") {
    return {
      orderId: order.orderId,
      totalPaid,
      totalPaidPaise,
      sheetsExpected,
      sheetsPrinted,
      ratePerSheet,
      earnedAmount: 0,
      refundableAmount: 0,
      refundablePaise: 0,
      isPartial: true,
      requiresReview: true,
      reason: "Physical output page count is unverified. Manual operator review required before refund.",
    };
  }

  // If zero sheets were printed (printer failed before starting, offline, or cancelled)
  if (sheetsPrinted <= 0) {
    return {
      orderId: order.orderId,
      totalPaid,
      totalPaidPaise,
      sheetsExpected,
      sheetsPrinted: 0,
      ratePerSheet,
      earnedAmount: 0,
      refundableAmount: fullRefundRupees,
      refundablePaise: totalPaidPaise,
      isPartial: false,
      requiresReview: false,
      reason: "Full refund: printing did not start or hardware failed before producing physical output.",
    };
  }

  // If all sheets were already printed
  if (sheetsPrinted >= sheetsExpected) {
    return {
      orderId: order.orderId,
      totalPaid,
      totalPaidPaise,
      sheetsExpected,
      sheetsPrinted,
      ratePerSheet,
      earnedAmount: totalPaid,
      refundableAmount: 0,
      refundablePaise: 0,
      isPartial: false,
      requiresReview: false,
      reason: "No refund: all requested physical sheets were successfully printed.",
    };
  }

  // Partial printing output verified
  const pr = prorateRefundPaise(totalPaidPaise, sheetsExpected, sheetsPrinted);
  const earnedAmount = pr.earnedRupees;
  const refundableAmount = Math.min(pr.refundableRupees, fullRefundRupees);

  return {
    orderId: order.orderId,
    totalPaid,
    totalPaidPaise,
    sheetsExpected,
    sheetsPrinted,
    ratePerSheet,
    earnedAmount,
    refundableAmount,
    refundablePaise: pr.refundablePaise,
    isPartial: true,
    requiresReview: false,
    reason: `Partial refund: ${sheetsPrinted} of ${sheetsExpected} sheets printed. Refunding unprinted portion (₹${refundableAmount}).`,
  };
}

/**
 * Initiates a refund through Cashfree and logs it in the database.
 */
export async function executeOrderRefund(params: {
  orderId:                 string;
  amount?:                 number; // in Rupees, defaults to available refundable balance
  reason:                  string;
  scenario?:               RefundScenario;
  initiatedBy?:            string; // "system" | "admin" | "kiosk_auto"
  forceManualReview?:      boolean;
}): Promise<{
  success:        boolean;
  status:         string;
  refundId:       string;
  cashfreeRefundId?: string;
  error?:         string;
}> {
  const [order] = await db
    .select()
    .from(orders)
    .where(eq(orders.orderId, params.orderId));

  if (!order) {
    throw new Error(`Order ${params.orderId} not found.`);
  }

  if (order.status !== "paid" && order.status !== "failed" &&
      order.status !== "requires_manual_review" && order.status !== "cancelled" &&
      order.status !== "refund_pending") {
    throw new Error(`Order ${params.orderId} is in status '${order.status}' and cannot be refunded.`);
  }

  if (!order.cashfreePaymentId && !order.cashfreeOrderId) {
    throw new Error(`Order ${params.orderId} has no Cashfree payment reference.`);
  }

  // Prevent refunding more than was paid
  const alreadyRefunded = order.refundedAmount || 0;
  const maxAvailable = refundCeilingRupees(order) - alreadyRefunded; // never more than was collected (paise-exact)
  const refundAmount = params.amount !== undefined ? params.amount : maxAvailable;

  if (refundAmount <= 0 || refundAmount > maxAvailable) {
    throw new Error(`Requested refund ₹${refundAmount} exceeds available refundable balance ₹${maxAvailable}.`);
  }

  // ── Deterministic refund identity (retries must never double-refund) ───────
  // refund_id = ref_<order>_<attempt>, attempt = (rows already recorded for this order) + 1.
  //  1. A live/successful row for the same amount => this is a retry of a refund that
  //     already exists: return it, call nothing.
  //  2. A FAILED row recorded because our call to Cashfree threw (no cfResponse: timeout,
  //     5xx, crash) is AMBIGUOUS, since Cashfree may have created the refund. Reuse its refund_id
  //     (and x-idempotency-key) so Cashfree de-duplicates instead of paying twice.
  //  3. A FAILED row that Cashfree answered (cfResponse set) is definitive => next attempt number.
  //  Two concurrent callers compute the same id; Cashfree de-dups the call and the
  //  unique cashfree_refund_id / idempotency_key columns de-dup the row.
  const priorRows = await db.select().from(refundTransactions).where(eq(refundTransactions.orderId, order.orderId));

  // One active refund per order ACROSS BOTH ledgers. (initiateRefund in src/lib/refunds.ts blocks when a live
  // refund_transactions row exists; this is the reverse direction.) A live row of a DIFFERENT amount would
  // otherwise reach Cashfree and then die on rt_one_active_per_order_uidx, leaving a gateway refund with no row.
  const adminLive = await db
    .select({ refundRef: adminRefunds.refundRef })
    .from(adminRefunds)
    .where(and(eq(adminRefunds.jobId, order.orderId), inArray(adminRefunds.status, [...ADMIN_ACTIVE_REFUND_STATUSES])))
    .limit(1);
  const blocked = crossLedgerRefundBlock(priorRows, adminLive, refundAmount);
  if (blocked) {
    return {
      success: false,
      status: blocked.status,
      refundId: blocked.refundId,
      error: blocked.ledger === "admin_refunds" ? `Admin refund ${blocked.refundId} is already in progress for this order.` : "Another refund is already in progress for this order.",
    };
  }

  const sameAmountRows = priorRows.filter((r) => r.requestedAmount === refundAmount);
  const existing = sameAmountRows.find((r) =>
    ["REFUND_REQUESTED", "REFUND_PROCESSING", "REFUNDED", "REFUND_REQUIRES_REVIEW", "SUCCESS", "PENDING"].includes(r.status),
  );
  if (existing) {
    return {
      success: existing.status !== "REFUND_REQUIRES_REVIEW",
      status: existing.status,
      refundId: existing.cashfreeRefundId,
      cashfreeRefundId: existing.cashfreeRefundId,
    };
  }
  const ambiguous = sameAmountRows.find((r) => r.status === "REFUND_FAILED" && !r.cfResponse);
  const refundId = ambiguous?.cashfreeRefundId ?? deriveRefundId(order.orderId, priorRows.length + 1);
  const idempotencyKey = `idemp_${refundId}`;
  const now = new Date();

  // Insert a new row, or overwrite the ambiguous failed row when re-using its refund id.
  const writeRefundRow = async (tx: any, values: typeof refundTransactions.$inferInsert) => {
    if (ambiguous) {
      const { createdAt: _c, ...rest } = values;
      await tx.update(refundTransactions).set({ ...rest, cfResponse: values.cfResponse ?? null }).where(eq(refundTransactions.id, ambiguous.id));
    } else {
      await tx.insert(refundTransactions).values(values);
    }
  };

  // If flagged for manual review, record as REFUND_REQUIRES_REVIEW without calling Cashfree
  if (params.forceManualReview) {
    await db.transaction(async (t) => {
      const tx = t as unknown as Tx;
      // paid / failed / refund_pending -> requires_manual_review through the central table (PIN released);
      // a cancelled order cannot enter it, so only the refund columns are written for that one.
      await moveOrderWithRefundFields(tx, {
        orderId: order.orderId,
        to: "requires_manual_review",
        actor: params.initiatedBy ?? "system",
        reason: `refund_flagged_for_review: ${params.reason}`.slice(0, 300),
        set: { refundStatus: "REFUND_REQUIRES_REVIEW", failureReason: params.reason },
        now,
      });

      await writeRefundRow(tx, {
        orderId:              order.orderId,
        cashfreePaymentId:    order.cashfreePaymentId ?? "",
        cashfreeRefundId:     refundId,
        requestedAmount:      refundAmount,
        completedAmount:      0,
        currency:             "INR",
        reason:               params.reason,
        status:               "REFUND_REQUIRES_REVIEW",
        initiatedBy:          params.initiatedBy ?? "system",
        idempotencyKey,
        failureReason:        "Flagged for manual review",
        createdAt:            now,
        updatedAt:            now,
      });
    });

    await logAuditEvent({
      eventType: "admin_action",
      orderId:   order.orderId,
      actorId:   params.initiatedBy ?? "system",
      details:   { reason: params.reason, amount: refundAmount, status: "REFUND_REQUIRES_REVIEW" },
    });

    return {
      success:  false,
      status:   "REFUND_REQUIRES_REVIEW",
      refundId,
      error:    "Refund flagged for manual review. Physical verification required.",
    };
  }

  // Call Cashfree Refund API
  try {
    const cfRefund = await createCashfreeRefund({
      orderId:      order.orderId,
      refundAmount: refundAmount,
      refundId,
      refundNote:   params.reason,
    });

    // Cashfree statuses: SUCCESS | PENDING | PENDING_APPROVAL | ONHOLD (in flight) | CANCELLED | REJECTED (dead).
    // https://www.cashfree.com/docs/api-reference/payments/latest/refunds/create
    const gwStatus = normaliseRefundStatus(cfRefund.refundStatus);
    const isSuccess = gwStatus === "SUCCESS";
    const dbStatus = isSuccess ? "REFUNDED" : gwStatus === "FAILED" ? "REFUND_FAILED" : "REFUND_PROCESSING";

    await db.transaction(async (t) => {
      const tx = t as unknown as Tx;
      // Insert into refund_transactions
      await writeRefundRow(tx, {
        orderId:              order.orderId,
        cashfreePaymentId:    order.cashfreePaymentId ?? "",
        cashfreeRefundId:     cfRefund.cfRefundId,
        requestedAmount:      refundAmount,
        completedAmount:      isSuccess ? refundAmount : 0,
        currency:             cfRefund.refundCurrency || "INR",
        reason:               params.reason,
        status:               dbStatus,
        initiatedBy:          params.initiatedBy ?? "system",
        idempotencyKey,
        failureReason:        cfRefund.statusDescription,
        cfResponse:           cfRefund,
        createdAt:            now,
        updatedAt:            now,
        completedAt:          isSuccess ? now : null,
      });

      // Update the order row through the central transition. The gateway call already happened, so a refused
      // transition only skips the status move; the refund columns are always written.
      if (isSuccess) {
        await applyRefundCompletionToOrder(tx, { orderId: order.orderId, now, actor: params.initiatedBy ?? "system", reason: `refund ${cfRefund.cfRefundId} success` });
      } else {
        await moveOrderWithRefundFields(tx, {
          orderId: order.orderId,
          to: "refund_pending",
          actor: params.initiatedBy ?? "system",
          reason: `refund ${cfRefund.cfRefundId} ${dbStatus}`,
          set: { refundStatus: dbStatus },
          now,
        });
      }
    });

    await logAuditEvent({
      eventType: isSuccess ? "refund_completed" : "refund_initiated",
      orderId:   order.orderId,
      actorId:   params.initiatedBy ?? "system",
      details:   {
        cfRefundId: cfRefund.cfRefundId,
        amount:     params.amount,
        status:     dbStatus,
        scenario:   params.scenario,
      },
    });

    await syncOrderToPrintJob(order.orderId);

    return {
      success:          isSuccess || dbStatus === "REFUND_PROCESSING",
      status:           dbStatus,
      refundId:         cfRefund.refundId,
      cashfreeRefundId: cfRefund.cfRefundId,
    };
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      // A concurrent call with the same deterministic refund id already recorded it.
      return { success: true, status: "REFUND_PROCESSING", refundId, cashfreeRefundId: refundId };
    }
    const errMsg = err instanceof Error ? err.message : "Unknown Cashfree refund error";
    console.error(`[refund] Cashfree refund failed for ${order.orderId}:`, err);

    await db.transaction(async (t) => {
      const tx = t as unknown as Tx;
      await writeRefundRow(tx, {
        orderId:           order.orderId,
        cashfreePaymentId: order.cashfreePaymentId ?? "",
        cashfreeRefundId:  refundId,
        requestedAmount:   refundAmount,
        completedAmount:   0,
        currency:          "INR",
        reason:            params.reason,
        status:            "REFUND_FAILED",
        initiatedBy:       params.initiatedBy ?? "system",
        idempotencyKey,
        failureReason:     errMsg,
        createdAt:         now,
        updatedAt:         now,
      });

      await tx
        .update(orders)
        .set({
          refundStatus: "REFUND_FAILED",
          updatedAt:    now,
        })
        .where(eq(orders.id, order.id));
    });

    await logAuditEvent({
      eventType: "refund_failed",
      orderId:   order.orderId,
      actorId:   params.initiatedBy ?? "system",
      details:   { error: errMsg, amount: params.amount },
    });

    return {
      success:  false,
      status:   "REFUND_FAILED",
      refundId,
      error:    errMsg,
    };
  }
}

/**
 * Synchronize the status of pending refunds by querying Cashfree API.
 */
export async function syncPendingRefunds(): Promise<{ synced: number; completed: number; failed: number }> {
  const pendingRefunds = await db
    .select()
    .from(refundTransactions)
    .where(eq(refundTransactions.status, "REFUND_PROCESSING"));

  let completed = 0;
  let failed = 0;

  for (const ref of pendingRefunds) {
    try {
      // Cashfree's GET refund path takes OUR merchant refund_id. cashfree_refund_id may hold
      // Cashfree's numeric cf_refund_id (set after a successful create), which always 404ed here.
      const statusRes = await getCashfreeRefundStatus(ref.orderId, merchantRefundIdOf(ref));
      const now = new Date();
      const gw = normaliseRefundStatus(statusRes.refundStatus);

      if (gw === "SUCCESS") {
        await db.transaction(async (t) => {
          const tx = t as unknown as Tx;
          // Guarded: only a still-processing row completes (a duplicate sync is a no-op).
          const [done] = await tx
            .update(refundTransactions)
            .set({
              status:          "REFUNDED",
              completedAmount: statusRes.refundAmount,
              completedAt:     now,
              updatedAt:       now,
            })
            .where(and(eq(refundTransactions.id, ref.id), eq(refundTransactions.status, "REFUND_PROCESSING")))
            .returning();
          if (!done) return;
          // Total = refunds completed on both ledgers; the status move goes through transitionOrder.
          await applyRefundCompletionToOrder(tx, { orderId: ref.orderId, now, actor: "system:refund-sync", reason: `refund ${ref.cashfreeRefundId} success` });
        });
        await syncOrderToPrintJob(ref.orderId);
        completed++;
      } else if (gw === "FAILED") {
        const [markedFailed] = await db
          .update(refundTransactions)
          .set({
            status:        "REFUND_FAILED",
            failureReason: statusRes.statusDescription || "Cashfree reported refund failure",
            updatedAt:     now,
          })
          .where(and(eq(refundTransactions.id, ref.id), eq(refundTransactions.status, "REFUND_PROCESSING")))
          .returning();
        if (markedFailed) {
          // Same as the webhook path: the order keeps its status (retry stays possible), refund_status says why.
          await db.update(orders).set({ refundStatus: "REFUND_FAILED", updatedAt: now }).where(and(eq(orders.orderId, ref.orderId), eq(orders.refundStatus, "REFUND_PROCESSING")));
        }
        failed++;
      }
    } catch (e) {
      console.warn(`[syncPendingRefunds] Failed to sync ${ref.cashfreeRefundId}:`, e);
    }
  }

  return { synced: pendingRefunds.length, completed, failed };
}

