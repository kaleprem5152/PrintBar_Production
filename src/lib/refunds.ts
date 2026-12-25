import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { jobLogs, orders, payments, printJobs, refundTransactions, refunds } from "@/db/schema";
import { transitionOrder } from "./server/orders";
import { applyRefundCompletionToOrder, refundedPaiseAcrossLedgers } from "./server/refunds";
import { isActiveRefundStatus } from "./server/payments-core";
import { listRefunds, type LedgerRefund } from "./server/refund-ledger";
import { ApiError } from "./api";
import { notify } from "./alerts";
import { PENDING_JOB_STATUSES } from "./constants";
import { cashfreeStatus, cfCreateRefund, cfGetRefund, GatewayError, mapRefundStatus } from "./cashfree";
import { inr } from "./format";

type Job = typeof printJobs.$inferSelect;
type Payment = typeof payments.$inferSelect;
type Refund = typeof refunds.$inferSelect;

/**
 * The order id Cashfree knows. PrintBar creates every gateway order with its own reference (PB-YYYY-NNNNN), which is the
 * job id. payments.order_id holds Cashfree's numeric cf_order_id, which its API does not accept: refunds and checks sent
 * with it were answered "order not found".
 */
export async function gatewayOrderId(payment: Pick<Payment, "jobId" | "orderId">): Promise<string> {
  const [o] = await db.select({ id: orders.orderId }).from(orders).where(eq(orders.orderId, payment.jobId));
  return o ? o.id : payment.orderId;
}

/** `rs` must hold the refunds of BOTH ledgers (listRefunds), or an automatic refund could be paid out a second time. */
export function computeEligibility(job: Job, payment: Payment | undefined, rs: Pick<LedgerRefund, "status" | "refundRef" | "amountPaise">[]) {
  const blockers: string[] = [];
  const total = job.pages * job.copies;
  const printed = Math.min(job.pagesPrinted, total);
  if (payment?.status === "refunded") blockers.push("This payment is already fully refunded");
  else if (!payment || payment.status !== "success") blockers.push("No confirmed payment exists for this job");
  const active = rs.find((r) => r.status === "requested" || r.status === "processing");
  if (active) blockers.push(`Refund ${active.refundRef} is already ${active.status} — duplicate refunds are blocked`);
  if (PENDING_JOB_STATUSES.includes(job.status)) blockers.push("Job is still pending/queued/printing — cancel it first");
  if (printed >= total && job.status === "completed") blockers.push("All pages were printed — not eligible for a refund");
  const committed = rs.filter((r) => r.status !== "failed").reduce((s, r) => s + r.amountPaise, 0);
  const amount = payment?.amountPaise ?? 0;
  const proportional = total > 0 ? Math.round((amount * (total - printed)) / total) : 0;
  const eligible = Math.max(0, Math.min(proportional - committed, amount - committed));
  if (!blockers.length && eligible < 100) blockers.push("Nothing left to refund for the unprinted pages");
  return {
    ok: blockers.length === 0,
    blockers,
    eligiblePaise: blockers.length ? 0 : eligible,
    printedPages: printed,
    totalPages: total,
    unprintedPages: total - printed,
    paidPaise: amount,
    committedPaise: committed,
  };
}

const CUSTOMER_STATUS = {
  requested: "Refund requested",
  processing: "Refund processing",
  success: "Refunded",
  failed: "Refund failed – support reviewing",
} as const;

// LOCK ORDER for every transaction in this module (initiateRefund, applyRefundStatus): print_jobs -> payments -> orders -> refunds.
export async function initiateRefund(
  user: { name: string },
  p: { jobId: string; amountPaise?: number; reason: string },
) {
  // Learn about refunds Cashfree already has for this order (made in its dashboard, or created by a call whose answer was
  // lost) before asking for another one. If Cashfree cannot be reached, nothing is started.
  if (cashfreeStatus().configured) {
    const [known] = await db.select({ id: orders.orderId }).from(orders).where(eq(orders.orderId, p.jobId));
    if (known) {
      const { syncOrderRefunds } = await import("./server/refund-gateway");
      try {
        await syncOrderRefunds(p.jobId, "precheck");
      } catch (e) {
        throw new ApiError(502, `Could not check existing refunds with Cashfree, so no refund was started: ${(e as Error).message}`);
      }
    }
  }
  const everyRefund = await listRefunds({ jobId: p.jobId });
  const created = await db.transaction(async (tx) => {
    const [job] = await tx.select().from(printJobs).where(eq(printJobs.id, p.jobId)).for("update");
    if (!job) throw new ApiError(404, "Job not found");
    const [payment] = await tx.select().from(payments).where(eq(payments.jobId, job.id)).orderBy(desc(payments.id)).limit(1).for("update");
    const rs = payment ? await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id)) : [];
    const el = computeEligibility(job, payment, [...rs, ...everyRefund.filter((r) => r.ledger === "auto")]);
    if (!el.ok) throw new ApiError(409, el.blockers[0], { blockers: el.blockers });
    // Authoritative ledger: the order must be able to enter refund_pending, and no refund may already be in
    // flight on the payments ledger (refund_transactions) - otherwise Cashfree would be asked twice.
    const [ord] = await tx.select().from(orders).where(eq(orders.orderId, job.id)).for("update");
    if (ord) {
      // refund_pending with a FAILED refund is a dead end only an operator can leave, so a new refund is allowed there.
      if (ord.status === "refunded" || (ord.status === "refund_pending" && ord.refundStatus !== "REFUND_FAILED")) throw new ApiError(409, `Order is already '${ord.status}' - duplicate refunds are blocked`);
      const ledger = await tx.select({ id: refundTransactions.id, status: refundTransactions.status }).from(refundTransactions).where(eq(refundTransactions.orderId, job.id));
      // Finished ones are already subtracted by computeEligibility, unless they arrived after everyRefund was read.
      const seen = new Map(everyRefund.filter((r) => r.ledger === "auto").map((r) => [r.id, r.status]));
      if (ledger.some((r) => isActiveRefundStatus(r.status) || (r.status !== "REFUND_FAILED" && seen.get(r.id) !== "success"))) {
        throw new ApiError(409, "A refund for this order already exists on the payments ledger - duplicate refunds are blocked");
      }
    }
    const amount = p.amountPaise ?? el.eligiblePaise;
    if (amount < 100) throw new ApiError(400, "Minimum refund is ₹1");
    if (amount > el.eligiblePaise) throw new ApiError(400, `Amount exceeds the eligible refund of ${inr(el.eligiblePaise)}`);
    const refundRef = `RF-${job.id}-${rs.length + 1}`;
    const type = amount >= payment!.amountPaise - el.committedPaise && el.committedPaise === 0 && amount === payment!.amountPaise ? "full" : "partial";
    const [refund] = await tx
      .insert(refunds)
      .values({ refundRef, paymentId: payment!.id, jobId: job.id, amountPaise: amount, type, reason: p.reason, initiatedBy: user.name })
      .returning();
    if (ord && ord.status === "refund_pending") {
      await tx.update(orders).set({ refundStatus: "REFUND_REQUESTED", refundableAmount: Math.round(amount / 100), updatedAt: new Date() }).where(eq(orders.orderId, job.id));
    } else if (ord) {
      const r = await transitionOrder(
        { orderId: job.id, to: "refund_pending", actor: `admin:${user.name}`, reason: `admin_refund ${refundRef}`, set: { refundStatus: "REFUND_REQUESTED", refundableAmount: Math.round(amount / 100) } },
        tx as unknown as Parameters<typeof transitionOrder>[1],
      );
      if (!r.ok) throw new ApiError(409, `Order is '${r.current ?? ord.status}' and cannot be refunded from here (${r.message})`);
    }
    await tx.update(printJobs).set({ status: "refund_pending", updatedAt: new Date() }).where(eq(printJobs.id, job.id));
    await tx.update(payments).set({ customerStatus: CUSTOMER_STATUS.requested }).where(eq(payments.id, payment!.id));
    await tx.insert(jobLogs).values({
      jobId: job.id,
      level: "info",
      message: `Refund ${refundRef} of ${inr(amount)} requested by ${user.name}: ${p.reason} (printed ${el.printedPages}/${el.totalPages} pages)`,
    });
    return { refund, payment: payment! };
  });
  await submitToGateway(created.refund, created.payment);
  const [fresh] = await db.select().from(refunds).where(eq(refunds.id, created.refund.id));
  return fresh;
}

async function submitToGateway(refund: Refund, payment: Payment) {
  if (!cashfreeStatus().configured) {
    await db
      .update(refunds)
      .set({
        gatewayMessage: "Cashfree credentials are not configured on this backend. Refund is recorded and awaiting gateway submission — use Reconcile once configured.",
        updatedAt: new Date(),
      })
      .where(eq(refunds.id, refund.id));
    return;
  }
  try {
    const r = await cfCreateRefund({ orderId: await gatewayOrderId(payment), refundId: refund.refundRef, amountPaise: refund.amountPaise, note: refund.reason });
    await applyRefundStatus(refund.id, mapRefundStatus(r.refund_status), {
      gatewayRefundId: r.cf_refund_id != null ? String(r.cf_refund_id) : undefined,
      gatewayStatus: r.refund_status,
      message: r.status_description,
    });
  } catch (e) {
    const ge = e instanceof GatewayError ? e : new GatewayError(0, "Gateway call failed", true);
    if (ge.retryable) {
      await db.update(refunds).set({ gatewayMessage: `${ge.message}. Refund remains requested — reconcile to retry safely (idempotent).`, updatedAt: new Date() }).where(eq(refunds.id, refund.id));
    } else {
      await applyRefundStatus(refund.id, "failed", { gatewayStatus: `HTTP ${ge.status}`, message: ge.message });
    }
  }
}

/** The ONLY place a refund can become successful — driven by gateway confirmation (create response, GET reconcile or signed webhook). */
export async function applyRefundStatus(
  refundId: number,
  status: "processing" | "success" | "failed",
  info: { gatewayRefundId?: string; gatewayStatus?: string; message?: string },
) {
  const out = await db.transaction(async (tx) => {
    // LOCK ORDER (same as initiateRefund): print_jobs -> payments -> orders -> refunds.
    // The refund row is read WITHOUT a lock first only to learn its (immutable) job/payment ids, then locked LAST and
    // re-read, so a concurrent initiateRefund (which locks job, payment, order first) can never deadlock with us.
    const [pre] = await tx.select({ jobId: refunds.jobId, paymentId: refunds.paymentId }).from(refunds).where(eq(refunds.id, refundId));
    if (!pre) return null;
    const [job] = await tx.select().from(printJobs).where(eq(printJobs.id, pre.jobId)).for("update");
    const [pay] = await tx.select().from(payments).where(eq(payments.id, pre.paymentId)).for("update");
    const [ord] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.orderId, pre.jobId)).for("update");
    const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for("update");
    if (!r || r.status === "success") return null; // terminal
    if (r.status === "failed" && status !== "success") return null;
    const now = new Date();
    await tx
      .update(refunds)
      .set({
        status,
        gatewayRefundId: info.gatewayRefundId ?? r.gatewayRefundId,
        gatewayStatus: info.gatewayStatus ?? r.gatewayStatus,
        gatewayMessage: info.message ?? r.gatewayMessage,
        updatedAt: now,
        completedAt: status === "processing" ? null : now,
      })
      .where(eq(refunds.id, r.id));
    const orderTx = tx as unknown as Parameters<typeof transitionOrder>[1];
    if (status === "success") {
      const refunded = pay.refundedPaise + r.amountPaise;
      // Both ledgers count: refunds completed through refund_transactions (payments / device flow) are part of the
      // total too, otherwise this order could be refunded twice and orders.refunded_amount would be overwritten.
      // (The refunds row above is already 'success' inside this transaction, so it is included in the sum.)
      const crossPaise = await refundedPaiseAcrossLedgers(tx as unknown as Parameters<typeof refundedPaiseAcrossLedgers>[0], job.id);
      const full = Math.max(refunded, crossPaise) >= pay.amountPaise;
      if (ord && ord.status === "refund_pending") {
        await transitionOrder(
          {
            orderId: job.id,
            to: full ? "refunded" : "failed",
            from: ["refund_pending"],
            actor: "system:refund-gateway",
            reason: `refund ${r.refundRef} success`,
            set: { refundedAmount: Math.round(Math.max(refunded, crossPaise) / 100), refundStatus: full ? "REFUNDED" : "PARTIALLY_REFUNDED", refundableAmount: 0 },
          },
          orderTx,
        );
      }
      else if (ord) {
        // The order had already left refund_pending (e.g. the gateway first said failed): still record the money.
        await applyRefundCompletionToOrder(tx as unknown as Parameters<typeof applyRefundCompletionToOrder>[0], { orderId: job.id, now, actor: "system:refund-gateway", reason: `refund ${r.refundRef} success` });
      }
      await tx.update(payments).set({ refundedPaise: refunded, customerStatus: full ? "Refunded" : "Partially refunded" }).where(eq(payments.id, pay.id));
      await tx
        .update(printJobs)
        .set({
          status: full ? "refunded" : job.pagesPrinted > 0 ? "partially_completed" : "failed",
          paymentStatus: full ? "refunded" : "partially_refunded",
          updatedAt: now,
        })
        .where(eq(printJobs.id, job.id));
    } else if (status === "failed") {
      await tx.update(payments).set({ customerStatus: CUSTOMER_STATUS.failed }).where(eq(payments.id, pay.id));
      if (ord && ord.status === "refund_pending") {
        await transitionOrder(
          {
            orderId: job.id,
            to: job.errorCode === "cancelled" ? "cancelled" : "failed",
            from: ["refund_pending"],
            actor: "system:refund-gateway",
            reason: `refund ${r.refundRef} failed`,
            set: { refundStatus: "REFUND_FAILED" },
          },
          orderTx,
        );
      }
      if (job.status === "refund_pending") {
        await tx
          .update(printJobs)
          .set({ status: job.errorCode === "cancelled" ? "cancelled" : job.pagesPrinted > 0 ? "partially_completed" : "failed", updatedAt: now })
          .where(eq(printJobs.id, job.id));
      }
    } else {
      await tx.update(payments).set({ customerStatus: CUSTOMER_STATUS.processing }).where(eq(payments.id, pay.id));
    }
    await tx.insert(jobLogs).values({
      jobId: job.id,
      level: status === "failed" ? "error" : "info",
      message: `Refund ${r.refundRef} → ${status}${info.message ? `: ${info.message}` : ""}`,
    });
    return { r, status };
  });
  if (out && out.status !== "processing") {
    await notify({
      type: "refund_update",
      severity: out.status === "failed" ? "warning" : "info",
      title: `Refund ${out.r.refundRef} ${out.status === "success" ? "completed" : "failed"}`,
      body: `${inr(out.r.amountPaise)} for job ${out.r.jobId}`,
      link: "/admin/payments?tab=refunds",
    });
  }
  return out;
}

export async function reconcileRefund(refundId: number) {
  const [r] = await db.select().from(refunds).where(eq(refunds.id, refundId));
  if (!r) throw new ApiError(404, "Refund not found");
  if (r.status === "success") return r;
  if (!cashfreeStatus().configured) throw new ApiError(503, "Cashfree is not configured — cannot reconcile with the gateway");
  const [pay] = await db.select().from(payments).where(eq(payments.id, r.paymentId));
  try {
    const g = await cfGetRefund(await gatewayOrderId(pay), r.refundRef);
    await applyRefundStatus(r.id, mapRefundStatus(g.refund_status), {
      gatewayRefundId: g.cf_refund_id != null ? String(g.cf_refund_id) : undefined,
      gatewayStatus: g.refund_status,
      message: g.status_description,
    });
  } catch (e) {
    if (e instanceof GatewayError && e.status === 404 && r.status === "requested") {
      await submitToGateway(r, pay); // never reached gateway → safe idempotent create
    } else if (e instanceof GatewayError) {
      throw new ApiError(502, `Gateway: ${e.message}`);
    } else throw e;
  }
  const [fresh] = await db.select().from(refunds).where(and(eq(refunds.id, r.id)));
  return fresh;
}
